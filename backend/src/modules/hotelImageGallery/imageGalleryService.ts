import prisma from "../../config/db"
import ApiError from "../../utils/ApiError";
import {
    cleanupUploadedCloudinaryImages,
    deleteCloudinaryImages,
} from "../../utils/cloudinaryImages";

export const getHotelImageGalleryService = async(hotelId:string) => {
    const hotelExist = await prisma.hotel.findUnique({where:{id:hotelId}});

    if(!hotelExist)
        throw new ApiError(404,"Hotel Does not found..");

    const hotelImage = await prisma.hotelImages.findMany({where:{hotelId}});
    return hotelImage;
}

export const updateHotelImageService = async(hotelId:string, urls:string[]) =>{
    let hotelExist;
    try {
        hotelExist = await prisma.hotel.findUnique({where:{id:hotelId}});
    } catch (error) {
        await cleanupUploadedCloudinaryImages(urls);
        throw error;
    }

    if(!hotelExist) {
        await cleanupUploadedCloudinaryImages(urls);
        throw new ApiError(404,"Hotel Does not found..");
    }

    let previousImages;
    try {
        previousImages = await prisma.hotelImages.findMany({
            where:{hotelId},
            select:{url:true},
        });
    } catch (error) {
        await cleanupUploadedCloudinaryImages(urls);
        throw error;
    }

    try {
        await prisma.$transaction([
            prisma.hotelImages.deleteMany({where:{hotelId}}),
            prisma.hotelImages.createMany({
                data:urls.map((url)=>({
                    hotelId,
                    url
                }))
            })
        ]);
    } catch (error) {
        await cleanupUploadedCloudinaryImages(urls);
        throw error;
    }

    await deleteCloudinaryImages(
        previousImages
            .map((image) => image.url)
            .filter((url) => !urls.includes(url)),
    );

    const updatedGalleryImage = await prisma.hotelImages.findMany({where:{hotelId},select:{url:true}})
    return updatedGalleryImage;
}