import { NextFunction, Request, Response } from "express"
import { ZodSchema } from "zod"
import {
  cleanupUploadedCloudinaryImages,
  getUploadedCloudinaryImageUrls,
} from "../utils/cloudinaryImages";

const validate = (schema:ZodSchema) => async(req:Request,res:Response,next:NextFunction) =>{
    try {
       const parsed:any = await schema.parseAsync({
        body : req.body,
        params : req.params,
        query : req.query,
       })

       req.body = parsed.body;
       
       next()
    } catch (error) {
        await cleanupUploadedCloudinaryImages(getUploadedCloudinaryImageUrls(req));
        next(error)
    }
}

export default validate